#!/usr/bin/env python3
"""Local-only model lifecycle/proxy. No News, database, email or IPFS credentials."""
import argparse,atexit,hashlib,json,os,pathlib,subprocess,threading,time,urllib.request,urllib.error,socketserver
import http.client, re
from http.server import BaseHTTPRequestHandler,ThreadingHTTPServer
from model_registry import read_registry
from model_runtime import model_slot,ModelBusy, ModelContextExceeded, CONTEXT_REJECTION, model_http_error_body
from briefing_quality import BRIEFING_RESPONSE_TOKENS
from briefing_recovery import transient

class Supervisor:
    def __init__(self,registry,state):
        self.registry=registry;self.state=state;self.process=None;self.loaded=None;self.last_used=0;self.mutex=threading.Lock();self.verified={};self.review_preempt=threading.Event();self.review_active=False
    def unload(self):
        if self.process is not None:
            self.process.terminate()
            try:self.process.wait(timeout=20)
            except subprocess.TimeoutExpired:self.process.kill();self.process.wait()
            self.process=None;self.loaded=None
    def prepare(self,name,m,r):
        path=pathlib.Path(m['path']);stamp=(path.stat().st_size,path.stat().st_mtime_ns)
        if self.verified.get(name)!=stamp:
            with path.open('rb') as f:digest=hashlib.file_digest(f,'sha256').hexdigest()
            if digest!=m['sha256']:raise ValueError('Model digest mismatch')
            self.verified[name]=stamp
        if not m.get('managed'):return
        if self.loaded==name and self.process.poll() is None:return
        self.unload()
        available=int(next(x.split()[1] for x in pathlib.Path('/proc/meminfo').read_text().splitlines() if x.startswith('MemAvailable:')))*1024
        if available < (r['reserve_mb']+m['memory_mb'])*1024**2:raise ModelBusy('Memory reserve')
        # Only spawn the pinned, locally configured executable; no shell command interpolation.
        port=int(m['endpoint'].split(':')[-1].split('/')[0])
        command=[r['executable'],'-m',m['path'],'--host','127.0.0.1','--port',str(port),'-c',str(m['context']),'-t','2','-np','1','--jinja']
        # Keep diagnostics inside the sandbox; opening /dev/null is intentionally denied.
        # Truncate for every load and cap server output by disabling routine logs.
        command+=['--log-disable']
        with (self.state/'model-startup.log').open('w') as log:
            self.process=subprocess.Popen(command,stdout=log,stderr=log,start_new_session=True)
        self.loaded=name
        deadline=time.monotonic()+120
        while time.monotonic()<deadline:
            if self.process.poll() is not None:raise RuntimeError('Model failed to start')
            try:
                with urllib.request.urlopen(m['endpoint'].removesuffix('/v1')+'/health',timeout=2) as q:
                    if q.status==200:return
            except Exception:time.sleep(.5)
        self.unload();raise TimeoutError('Model readiness timeout')
    def run(self,request,mode,task):
        r=read_registry(self.registry);name=request.get('model')
        if name not in r['models']:raise ValueError('Unknown model')
        m=r['models'][name]
        if mode!='benchmark' and m['status']!='approved':raise ValueError('Model is benchmark-only')
        # Only a valid approved foreground request may interrupt a review.
        if task!='daily-report' and self.review_active:
            self.review_preempt.set()
            acquired=self.mutex.acquire(timeout=16)
        else:acquired=self.mutex.acquire(blocking=False)
        if not acquired:raise ModelBusy()
        self.review_active=task=='daily-report';self.review_preempt.clear()
        start=time.monotonic();loaded=None
        try:
            with model_slot(self.state,task):
                self.prepare(name,m,r);loaded=time.monotonic()
                request={**request,'model':name,'max_tokens':min(request.get('max_tokens',320),m['max_tokens'])}
                if task=='daily-report':
                    result=self.review_completion(m,request)
                else:
                    payload = json.dumps(request).encode()
                    if task == 'briefing' and mode == 'production' and m.get('briefing_token_budget') is True:
                        check_briefing_context(m, payload, request['max_tokens'])
                    req=urllib.request.Request(m['endpoint']+'/chat/completions',data=payload,headers={'Content-Type':'application/json'})
                    try:
                        with urllib.request.urlopen(req,timeout=900) as response:result=json.load(response)
                    except urllib.error.HTTPError as error:
                        if task == 'briefing' and mode == 'production' and confirmed_context_overflow(error):
                            raise ModelContextExceeded() from None
                        raise
                finished=time.monotonic()
                if m.get('managed'):self.last_used=finished
                result['news_metrics']={'model_id':name,'digest':m['sha256'],'load_seconds':round(loaded-start,3),'inference_seconds':round(finished-loaded,3),'mode':mode}
                reason=result.get('choices',[{}])[0].get('finish_reason') if result.get('choices') else None
                reason=reason if reason in ('stop','length','content_filter','tool_calls','function_call') else 'unknown'
                # ok describes transport, never reviewed content quality.
                self.event({'ok':True,'task':task,**result['news_metrics'],'tokens':result.get('usage',{}).get('completion_tokens'),'finish_reason':reason,'output_complete':True if reason=='stop' else False if reason in ('length','content_filter') else None,'elapsed_seconds':round(finished-start,3)})
                return result
        except Exception as e:
            # Replace only this managed child after transport/server failure;
            # never restart unrelated models/services or bypass approval gates.
            if m.get('managed') and transient(e):self.unload()
            if m.get('managed'):self.last_used=time.monotonic()
            finished=time.monotonic()
            self.event({'ok':None if isinstance(e,ModelBusy) else False,'task':task,'model_id':name,'mode':mode,'outcome':'deferred' if isinstance(e,ModelBusy) else 'failed','error':type(e).__name__,'elapsed_seconds':round(finished-start,3),'load_seconds':round(loaded-start,3) if loaded is not None else None,'inference_seconds':round(finished-loaded,3) if loaded is not None else None,'output_complete':None});raise
        finally:
            self.review_active=False
            self.mutex.release()
    def review_completion(self,model,request):
        # Streaming lets foreground demand interrupt at the next token. Closing the
        # upstream connection cancels only this request, not the shared model server.
        payload={**request,'stream':True,'stream_options':{'include_usage':True},'chat_template_kwargs':{'enable_thinking':False},'max_tokens':min(request.get('max_tokens',192),192)}
        req=urllib.request.Request(model['endpoint']+'/chat/completions',data=json.dumps(payload).encode(),headers={'Content-Type':'application/json'})
        text=[];reason=None;usage={};start=time.monotonic()
        with urllib.request.urlopen(req,timeout=15) as response:
            for line in response:
                if self.review_preempt.is_set() or time.monotonic()-start>120:raise ModelBusy('Review yielded')
                if not line.startswith(b'data:'):continue
                data=line[5:].strip()
                if data==b'[DONE]':break
                chunk=json.loads(data)
                if chunk.get('usage'):usage=chunk['usage']
                for choice in chunk.get('choices',[]):
                    text.append(choice.get('delta',{}).get('content') or '')
                    reason=choice.get('finish_reason') or reason
        if reason!='stop':raise ModelBusy('Incomplete review')
        return {'choices':[{'finish_reason':reason,'message':{'content':''.join(text)}}],'usage':usage}
    def event(self,value):
        self.state.mkdir(parents=True,exist_ok=True)
        path=self.state/'model-events.jsonl'
        if path.exists() and path.stat().st_size>10_000_000:os.replace(path,self.state/'model-events.previous.jsonl')
        with path.open('a') as f:f.write(json.dumps({'at':time.time(),**value})+'\n')
    def reap(self):
        while True:
            time.sleep(15)
            if self.mutex.acquire(blocking=False):
                try:
                    if self.process and time.monotonic()-self.last_used>read_registry(self.registry)['idle_seconds']:self.unload()
                finally:self.mutex.release()

class BriefingTokenCountUnavailable(ModelBusy):
    pass


class NoTokenCountRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def check_briefing_context(model, payload, response_tokens):
    """Use only the opted-in backend's chat tokenizer, with the exact generation payload."""
    endpoint = model['endpoint']
    context = model.get('context')
    if (not re.fullmatch(r'http://127\.0\.0\.1:[0-9]{1,5}/v1', endpoint)
            or type(context) is not int or context <= BRIEFING_RESPONSE_TOKENS + 1
            or type(response_tokens) is not int or response_tokens != BRIEFING_RESPONSE_TOKENS):
        raise BriefingTokenCountUnavailable('Briefing token budget configuration unavailable')
    request = urllib.request.Request(
        endpoint + '/chat/completions/input_tokens', data=payload,
        headers={'Content-Type': 'application/json'},
    )
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoTokenCountRedirect())
    try:
        with opener.open(request, timeout=2) as response:
            raw = response.read(513)
        counted = json.loads(raw) if len(raw) <= 512 else None
    except (OSError, ValueError, http.client.HTTPException):
        counted = None
    if not isinstance(counted, dict) or counted.get('object') != 'response.input_tokens':
        raise BriefingTokenCountUnavailable('Briefing token count unavailable')
    tokens = counted.get('input_tokens')
    if type(tokens) is not int or tokens < 1:
        raise BriefingTokenCountUnavailable('Briefing token count unavailable')
    # Leave the end-of-context token the server reserves before stopping or shifting.
    if tokens + response_tokens >= context:
        raise ModelContextExceeded()


def confirmed_context_overflow(error):
    if error.code != 400:
        return False
    body = model_http_error_body(error)
    detail = body.get('error') if isinstance(body, dict) else None
    if not isinstance(detail, dict) or detail.get('type') != 'exceed_context_size_error' or detail.get('code') != 400:
        return False
    prompt_tokens = detail.get('n_prompt_tokens')
    context_tokens = detail.get('n_ctx')
    return type(prompt_tokens) is int and type(context_tokens) is int and prompt_tokens >= context_tokens > 0


def completion_response(supervisor, request, mode, task):
    try:
        return 200, supervisor.run(request, mode, task)
    except ModelContextExceeded:
        return 413, {'error': CONTEXT_REJECTION}


if __name__=='__main__':
    p=argparse.ArgumentParser();p.add_argument('--registry',required=True);p.add_argument('--state',required=True);p.add_argument('--port',type=int,default=8092);args=p.parse_args()
    from filesystem_sandbox import restrict_files
    registry=read_registry(args.registry)
    pathlib.Path(args.state).mkdir(parents=True,exist_ok=True)
    restrict_files(['/usr','/lib','/lib64','/proc',pathlib.Path(__file__).parent,args.registry,pathlib.Path(registry['executable']).parent]+[m['path'] for m in registry['models'].values()], [args.state])
    supervisor=Supervisor(args.registry,pathlib.Path(args.state));atexit.register(supervisor.unload)
    threading.Thread(target=supervisor.reap,daemon=True).start()
    class Handler(BaseHTTPRequestHandler):
        def log_message(self,*args):pass
        def reply(self,status,value):
            body=json.dumps(value).encode();self.send_response(status);self.send_header('Content-Type','application/json');self.send_header('Content-Length',str(len(body)));self.end_headers();self.wfile.write(body)
        def do_GET(self):
            if self.path=='/health':self.reply(200,{'ok':True,'managed_model':supervisor.loaded})
            else:self.reply(404,{'error':'Not found'})
        def do_POST(self):
            if self.path!='/v1/chat/completions':return self.reply(404,{'error':'Not found'})
            size=int(self.headers.get('Content-Length','0'))
            if size<1 or size>100000:return self.reply(400,{'error':'Invalid request size'})
            try:self.reply(*completion_response(supervisor,json.loads(self.rfile.read(size)),self.headers.get('X-News-Mode','production'),self.headers.get('X-News-Task','briefing')))
            except ModelBusy:self.reply(503,{'error':'Model busy or insufficient memory'})
            except Exception as e:self.reply(502,{'error':type(e).__name__})
    class UnixServer(socketserver.ThreadingMixIn,socketserver.UnixStreamServer):
        daemon_threads=True
    socket_path=pathlib.Path(args.state)/'model-gateway.sock'
    socket_path.unlink(missing_ok=True)
    unix_server=UnixServer(str(socket_path),Handler);socket_path.chmod(0o600)
    threading.Thread(target=unix_server.serve_forever,daemon=True).start()
    ThreadingHTTPServer(('127.0.0.1',args.port),Handler).serve_forever()

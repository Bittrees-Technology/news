import {z} from 'zod';
import {briefingSemanticDecisionSchema,validateBriefingSemanticDecision} from './briefing-semantic-review';
import type {createBriefingListingJournal} from './briefing-listing-journal';
import type {createBriefingListingPending} from './briefing-listing-pending';
import {prepareListingSemanticDecision} from './briefing-listing-writers';

type Journal=ReturnType<typeof createBriefingListingJournal>;
type Control=ReturnType<typeof createBriefingListingPending>;
export type FencedSemanticReview=(input:{
 actorId:string;operationId:string|null;decision:unknown;
 authorize:()=>Promise<void>;signal:AbortSignal;
})=>Promise<{ok:true;itemId:string}>;

// This is an opt-in server adapter. The live route supplies no binding.
// Journal inputs come from the exact normalized decision and the signed-in
// actor after the ordinary session, same-origin and staff checks.
export function createFencedSemanticReview({journal,control}:{
 journal:Pick<Journal,'describeEditorialMutation'|'mutate'>;
 control:Pick<Control,'begin'|'reconcileEditorialWithholding'>;
}):FencedSemanticReview{
 return async({actorId,operationId,decision:input,authorize,signal})=>{
  const id=z.uuid().parse(operationId);
  const decision=briefingSemanticDecisionSchema.parse(input);
  const command=prepareListingSemanticDecision(id,actorId,decision.id,decision);
  const deadline=AbortSignal.any([signal,AbortSignal.timeout(6000)]);
  const verifyActor=async()=>{
   deadline.throwIfAborted();
   await authorize();
   deadline.throwIfAborted();
  };
  await verifyActor();
  const described=await journal.describeEditorialMutation(command.mutation,
   db=>validateBriefingSemanticDecision(db,decision),deadline);
  if(described.plan){
   const phase=await control.begin(described.plan,undefined,deadline);
   if(phase==='pending'){
    await journal.mutate(command.mutation,async db=>{
     await verifyActor();
     await command.apply(db);
    },deadline);
   }else if(phase==='current'){
    // A settled hold must be accompanied by the exact durable source
    // mutation; an incomplete or restored journal cannot invent success.
    if((await journal.describeEditorialMutation(command.mutation,
     db=>validateBriefingSemanticDecision(db,decision),deadline)).plan)throw Error('Editorial source receipt is unavailable');
   }else throw Error('Editorial hold is unavailable');
  }
  await control.reconcileEditorialWithholding(id,described.sourceRevision,deadline);
  return {ok:true,itemId:decision.id};
 };
}

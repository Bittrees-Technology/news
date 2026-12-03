import test from 'node:test';
import assert from 'node:assert/strict';
import {reportingKeys,semanticTerms,storedSemanticTerms} from '../lib/semantic-terms';

test('aliases, broader subjects and new headline phrases retain verbatim evidence',()=>{
 const terms=semanticTerms({title:'EU funds solar power research in Tokyo',excerpt:'The team calls the material “layered amber glass”.'});
 assert.deepEqual(terms['european union'],{label:'European Union',phrase:'EU',field:'title',kind:'subject',parent:'Organizations',alias:true});
 assert.equal(terms['solar power'].parent,'Energy');
 assert.equal(terms.energy.kind,'category');
 assert.equal(terms.tokyo.kind,'place');
 assert.equal(terms['layered amber glass'].field,'excerpt');
 assert.ok(!semanticTerms({title:'Who is ready?',excerpt:'Eu falo.'})['world health organization']);
});
test('agencies and verbatim titles provide independent syndication signals',()=>{
 const a=reportingKeys({title:'Shared report!',authors:['Reuters'],source_id:'bbc-world'});
 const b=reportingKeys({title:'Shared report',authors:['Reuters'],source_id:'france24'});
 assert.equal(a.copy,b.copy);assert.equal(a.origin,b.origin);assert.notEqual(a.family,b.family);
});

test('archive words retain evidence from completed briefing fields, including legacy documents',()=>{
 const item={title:'Observatory confirms detection',excerpt:'An experiment detected xenon.',
   document:{briefing:{overview:'Spectroscopy measured titanium dioxide.',points:['An interferometer measured CO2.'],
     limitations:'The xenolith measurement remains preliminary.'}}};
 const terms=semanticTerms(item);
 for(const [key,field] of [['spectroscopy','overview'],['interferometer','points'],['co2','points'],['xenolith','limitations'],['xenon','excerpt']]){
   assert.equal(terms[key].field,field);
 }
 assert.deepEqual(storedSemanticTerms(item).co2,['CO2','points']);
 assert.equal(terms.the,undefined);
 assert.ok(!terms['archive-secret']);
 assert.ok(!semanticTerms({...item,source_context:'archive-secret'} as typeof item)['archive-secret']);
});

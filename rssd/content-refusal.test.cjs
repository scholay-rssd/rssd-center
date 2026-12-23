'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const {refusalOf,refusalIn,errorIn}=require('./content-refusal.cjs');

// The words of the provider's documentation (error-code, "inappropriate content" and the group around it).
const MORE=' For details, see: https://help.aliyun.com/zh/model-studio/error-code#inappropriate-content';

test('a refusal for content is told from the code, whichever way the service or the aggregator spells it',()=>{
 for(const [error,stage] of [
  [{code:'data_inspection_failed',type:'data_inspection_failed',message:'Input data may contain inappropriate content.'+MORE},'input'],
  [{code:'data_inspection_failed',type:'data_inspection_failed',message:'Output data may contain inappropriate content.'+MORE},'output'],
  [{code:'DataInspectionFailed',message:'Input or output data may contain inappropriate content.'},'unknown'],
  [{code:'DataInspectionFailed',message:'Input image data may contain inappropriate content.'},'input'],
  [{code:'FaqRuleBlocked',message:'Input or output data is blocked by faq rule.'},'unknown'],
  [{code:'CustomRoleBlocked',message:'Input or output data may contain inappropriate content with custom rule.'},'unknown'],
  [{code:'IPInfringementSuspect',message:'Input data is suspected of being involved in IP infringement.'},'input'],
  // The aggregator's own word check, its plugins, and what it makes of a provider's block.
  [{code:'sensitive_words_detected',type:'new_api_error',message:'user sensitive words detected'},'input'],
  [{code:'request_rejected',type:'new_api_error',message:'Request rejected by policy (code: request_filtered)'},'input'],[{code:'response_rejected',type:'new_api_error',message:'The reply was flagged by content moderation (code: moderation.flagged)'},'output'],
  [{code:'prompt_blocked',type:'new_api_error',message:'x'},'input'],
  // The code only in `type`, and a service that says nothing more.
  [{type:'data_inspection_failed',message:''},'unknown'],
 ])assert.deepEqual(refusalOf(error),{stage,code:error.code||error.type},JSON.stringify(error));
});

test('an aggregator that loses the code on the way still leaves the message',()=>{
 for(const [message,stage] of [['Input data may contain inappropriate content.','input'],['Output data may contain inappropriate content.','output'],['Input or output data may contain inappropriate content.','unknown'],
  ['The image content does not comply with green network verification.','input'],['Qwen rejected the input image before model inference; no actual ad/porn/OCR result was produced.','input'],
  ['Input or output data is blocked by faq rule.','unknown']])
  assert.deepEqual(refusalOf({code:'bad_response_status_code',type:'bad_response_status_code',message:message+' (request id: 2026)'}),{stage,code:'bad_response_status_code'});
 assert.deepEqual(refusalOf({message:'Input data may contain inappropriate content.'}),{stage:'input',code:'unknown'});
});

test('a check that failed or is busy, a request that is malformed and a spent budget are not refusals',()=>{
 for(const error of [{code:'InvalidParameter.DataInspection',message:'Unable to download the media resource during the data inspection process.'},{code:'throttling.data_inspection',message:'Too many requests'},
  {code:'internal_error.data_inspection',message:'Content moderation service unavailable.'},{code:'timeout.data_inspection',message:'Timed out during the data inspection process.'},
  {code:'InternalError.DataInspection',message:'Content moderation service unavailable.'},{code:'context_length_exceeded',message:'messages too long'},{code:'insufficient_user_quota',message:'额度不足'},
  {code:'invalid_parameter_error',message:'content field is a required field'},{code:'bad_response_status_code',message:'bad response status code 400'},
  // A plugin of the aggregator's that is about something else, and its codes in another service's mouth.
  {code:'request_rejected',type:'new_api_error',message:'At most 3 pictures (code: too_many_pictures)'},{code:'response_rejected',type:'new_api_error',message:'blocked'},{code:'request_rejected',type:'invalid_request_error',message:'x (code: request_filtered)'},
  // An error that quotes the request, which can hold the very sentence.
  ...["'","\"",'`','“','‘','「'].map(mark=>({code:'invalid_parameter_error',message:`Unknown role ${mark}Input data may contain inappropriate content.`})),
  {code:'constructor',message:''},{code:400,type:null,message:7},{},null,undefined])assert.equal(refusalOf(error),null,JSON.stringify(error));
});

test('it is found in a whole answer and in a piece of a streamed one, as an error or as the reason an answer ended',()=>{
 const error={code:'data_inspection_failed',message:'Output data may contain inappropriate content.'};
 assert.deepEqual(refusalIn({error,id:'chatcmpl-1',request_id:'1'}),{stage:'output',code:'data_inspection_failed'});
 // The provider's own shape, with no error object around it.
 assert.deepEqual(refusalIn({code:'DataInspectionFailed',message:'Input data may contain inappropriate content.',request_id:'1'}),{stage:'input',code:'DataInspectionFailed'});
 assert.deepEqual(refusalIn({error:'Input data may contain inappropriate content.'}),{stage:'input',code:'unknown'});
 assert.deepEqual(refusalIn({choices:[{delta:{},finish_reason:'content_filter'}]}),{stage:'output',code:'content_filter'});
 assert.deepEqual(refusalIn({choices:[{message:{content:'半'},finish_reason:'content_filter'}]}),{stage:'output',code:'content_filter'});
 for(const value of [{choices:[{delta:{content:'data_inspection_failed'},finish_reason:null}]},{choices:[{finish_reason:'stop'}]},{choices:[],usage:{prompt_tokens:1}},{error:{message:'server on fire'}},{error:'Input data'},null,7,'x',[]])assert.equal(refusalIn(value),null,JSON.stringify(value));
 // An answer that names a code beside its choices is an answer.
 assert.equal(errorIn({code:'0',message:'ok',choices:[{message:{content:'好'}}]}),null);
 assert.deepEqual(errorIn({error:'boom'}),{message:'boom'});assert.deepEqual(errorIn({error:{code:'x'}}),{code:'x'});
});

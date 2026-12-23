'use strict';
// Whether a model service turned a request down for its content, or stopped an answer for that. The AI relay
// (site-ai.cjs) asks it of an error, of a whole answer and of each piece of a streamed one.
//
// The Center's upstream is an aggregator of the new-api kind with Alibaba Cloud's Model Studio (百炼) behind it. This
// is what they say, from the provider's documentation (help.aliyun.com/zh/model-studio/error-code) and new-api's
// source, both read on 2026-12-23:
// - The provider answers HTTP 400 with the code `data_inspection_failed`, or `DataInspectionFailed` in its own format.
//   Rules a customer has set there answer `FaqRuleBlocked` and `CustomRoleBlocked`, and a suspected infringement
//   `IPInfringementSuspect`. The message says which of the two did not pass, "Input data may contain …" or "Output
//   data may contain …", or does not tell them apart: "Input or output data may contain …".
// - new-api passes an error object on with its status, message, type and code. An error in the provider's own format
//   loses its code on the way (`bad_response_status_code`) and keeps its message, so the message is read as well.
// - In a stream that has begun new-api passes each `data:` line on as it came. The documentation does not show what a
//   refusal looks like there, so an error object in any piece is read like the one of an HTTP answer.
// - new-api checks words itself, where its owner has set that up: `sensitive_words_detected`, which comes with HTTP
//   500. In later versions plugins turn away a request or an answer (`request_rejected`, `response_rejected`), for
//   whatever reason their owner likes. The two it comes with that look at the words say so at the end of the message:
//   the filter with `(code: request_filtered)`, the moderation with `(code: moderation.flagged)`.
//   `prompt_blocked` is what it makes of a provider's own block, and an answer that a filter stopped ends with the finish reason `content_filter`.
//
// Not refusals, though they sound like it: `InvalidParameter.DataInspection` (a picture could not be fetched to be
// checked), the check itself being slow, busy or down (`throttling.`, `timeout.`, `internal_error.data_inspection`),
// and an error about something else that quotes the request, whatever stands in the quotation.

// Codes that are about content, without case, dashes and underscores, and which side each is about. null: its message says.
const CODES={datainspectionfailed:null,faqruleblocked:null,customroleblocked:null,ipinfringementsuspect:'input',
 sensitivewordsdetected:'input',promptblocked:'input',contentfilter:'input'};
// new-api's own codes for what a plugin turned away, and how its message ends when that was for the content.
const PLUGIN={requestrejected:'input',responserejected:'output'},PLUGIN_SAID=/\(code: (?:request_filtered|moderation\.flagged)\)/;
// The service's own sentence, and not one it quotes: no quotation mark comes before it.
const MESSAGE=/^[^'"`“‘「]*(?:may contain inappropriate content|blocked by faq rule|suspected of being involved in IP infringement|does not comply with green network verification|rejected the input image before model inference)/i;
const text=value=>typeof value==='string'?value:'';
const plain=code=>code.toLowerCase().replace(/[-_]/g,'');
const stageOf=message=>/input or output/i.test(message)?'unknown':/\boutput\b/i.test(message)?'output':/\binput\b|\bimage content\b/i.test(message)?'input':'unknown';

// An error as the service gave it, {code, type, message}: null, or which side did not pass and the service's own code.
function refusalOf(error){
 const code=text(error?.code),type=text(error?.type),message=text(error?.message);
 for(const name of [code,type]){
  const known=Object.hasOwn(CODES,plain(name))?CODES:plain(type)==='newapierror'&&PLUGIN_SAID.test(message)&&Object.hasOwn(PLUGIN,plain(name))?PLUGIN:null;
  if(known)return {stage:known[plain(name)]??stageOf(message),code:name.slice(0,100)};
 }
 return MESSAGE.test(message)?{stage:stageOf(message),code:(code||type||'unknown').slice(0,100)}:null;
}
// The error in what a service sent as its answer or as a piece of one, or null: {"error": …}, or the provider's own
// {"code", "message"} with no answer beside it.
function errorIn(value){
 if(!value||typeof value!=='object')return null;
 if(value.error)return typeof value.error==='object'?value.error:{message:text(value.error)};
 return typeof value.code==='string'&&typeof value.message==='string'&&!Array.isArray(value.choices)?value:null;
}
// A refusal in what a service sent as its answer or as a piece of one, or null.
function refusalIn(value){
 const error=errorIn(value);if(error)return refusalOf(error);
 const choice=Array.isArray(value?.choices)?value.choices[0]:null;
 return choice?.finish_reason==='content_filter'?{stage:'output',code:'content_filter'}:null;
}
module.exports={refusalOf,refusalIn,errorIn};

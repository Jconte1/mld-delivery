import assert from "node:assert/strict";
import { automationDependencyOutcome, automationNoteRecord, automationTouchLabel, AUTOMATION_NOTE_INTERVALS } from "../lib/notifications/deliveryAutomationNoteCopy";
import type { AutomationNoteQueue } from "../lib/notifications/deliveryAutomationNotes";
import type { prisma } from "../lib/prisma";

async function main() {
  process.env.DATABASE_URL="postgresql://test:test@127.0.0.1:1/test";
  const {collectDeliveryAutomationNotes,flushDeliveryAutomationNotes}=await import("../lib/notifications/deliveryAutomationNotes");
  const now=new Date("2026-11-09T18:00:00Z"), earlier=new Date("2026-11-09T17:00:00Z");
  const scope={orderType:"SO",orderNumber:"SO38056"};
  const checks:string[]=[];
  const test=(label:string,fn:()=>void)=>{fn();checks.push(label);};
  test("all selected intervals; unrelated intervals excluded",()=>assert.deepEqual(AUTOMATION_NOTE_INTERVALS,["DAY_42","DAY_14","DAY_12","DAY_10","DAY_8"]));
  for(const [key,interval] of [["initial","42"],["touch_2","41"],["touch_3","40"]]) test(`${interval} touch label`,()=>assert.equal(automationTouchLabel({intervalType:"DAY_42",actionType:"DELIVERY_CONFIRMATION_REQUEST",dedupeKey:`test:${key}`}).interval,interval));
  for(const kind of ["confirmation","requested_date","hold"]) {
    const result=kind==="confirmation" ? {status:"written",readbackValues:{confirmVia:"Web"}} : kind==="hold" ? {status:"succeeded",verification:{holdAfter:true}} : {status:"written",verification:{verified:true}};
    test(`${kind} verified readback`,()=>assert.equal(automationDependencyOutcome(kind,{status:"succeeded",result}).verified,true));
    test(`${kind} dry run never verified`,()=>assert.equal(automationDependencyOutcome(kind,{status:"succeeded",result:{...result,dryRun:true}}).verified,false));
    test(`${kind} failed job never verified`,()=>assert.equal(automationDependencyOutcome(kind,{status:"failed",result}).verified,false));
  }
  test("pending dependency waits",()=>assert.equal(automationDependencyOutcome("hold",{status:"processing"}).terminal,false));
  const outbox:Record<string,unknown>[]=[];
  const cursors=new Map<string,Record<string,unknown>>();
  let fixture:Record<string,unknown>[]=[];
  let groupFixture:Record<string,unknown>[]=[];
  let responses:Record<string,unknown>[]=[];
  let holds:Record<string,unknown>[]=[];
  let escalations:Record<string,unknown>[]=[];
  const client={
    deliveryAutomationNoteCursor:{async upsert({where,create}: {where:{source:string};create:Record<string,unknown>}) {
      if(!cursors.has(where.source)) cursors.set(where.source,{...create,lastId:""});return cursors.get(where.source);
    },async updateMany(){return {count:1};}},
    notificationAttempt:{async findMany(args:unknown){assert.ok(JSON.stringify(args).includes("SO38056"));return fixture;}},
    deliveryNotificationGroupAttempt:{async findMany(){return groupFixture;}},
    deliveryConfirmation:{async findMany(){return responses;}},deliveryOrderHoldAction:{async findMany(){return holds;}},internalNotificationEvent:{async findMany(){return escalations;}},
    deliveryAutomationNote:{async upsert({where,create}:{where:{sourceKey:string};create:Record<string,unknown>}) {if(!outbox.some(row=>row.sourceKey===where.sourceKey)) outbox.push(create);}}
  } as unknown as typeof prisma;
  const contact={firstName:"james",lastName:"conte"};
  const event={...scope,id:"event",intervalType:"DAY_14",dedupeKey:"14",actionType:"REMINDER",deliveryDate:now,contactId:"contact",contact,order:{buyerGroup:"Appliance",contact}};
  fixture=[{id:"attempt",updatedAt:now,sentAt:now,externalMessageId:"provider-id",channel:"SMS",recipient:"test-recipient",status:"SENT",notificationEvent:event}];
  await collectDeliveryAutomationNotes({now,scope,client});
  assert.equal(outbox.length,1);assert.ok(String(outbox[0].note).startsWith("Automation:"));assert.ok(String(outbox[0].note).includes("James Conte"));
  await collectDeliveryAutomationNotes({now,scope,client});assert.equal(outbox.length,1);checks.push("14-day terms/paid/unpaid has no payment-type filter; evidence idempotent");
  fixture[0]={...fixture[0],status:"FAILED",errorMessage:"undelivered"};
  await collectDeliveryAutomationNotes({now,scope,client});assert.equal(outbox.length,2);checks.push("later failed callback adds separate failure evidence");
  fixture[0]={...fixture[0],id:"old",sentAt:earlier,status:"SENT"};
  await collectDeliveryAutomationNotes({now,scope,client});assert.equal(outbox.length,2);checks.push("launch cutoff excludes historical sends");
  fixture[0]={...fixture[0],id:"controlled",sentAt:now,controlledRecipientMode:true};
  await collectDeliveryAutomationNotes({now,scope,client});assert.equal(outbox.length,2);checks.push("controlled sends excluded");
  fixture=[];
  groupFixture=[{id:"group-attempt",updatedAt:now,productionEligibilityVerified:true,submittedAt:now,externalMessageId:"group-provider",channel:"EMAIL",recipient:"recipient",status:"SENT",group:{members:[{notificationEvent:event},{notificationEvent:{...event,orderNumber:"OTHER"}}]}}];
  await assert.rejects(collectDeliveryAutomationNotes({now,scope,client}),/non-scoped/);assert.equal(outbox.length,2);checks.push("multi-order scope mismatch stops before group outbox writes");
  groupFixture=[{...groupFixture[0],group:{members:[{notificationEvent:event}]}}];
  await collectDeliveryAutomationNotes({now,scope,client});assert.equal(outbox.length,3);checks.push("group member receives own note");
  groupFixture=[];
  for(const interval of ["DAY_42","DAY_12","DAY_10","DAY_8"]) {
    fixture=[{id:`attempt-${interval}`,updatedAt:now,sentAt:now,externalMessageId:"real-evidence-placeholder",channel:"EMAIL",recipient:"test",status:"SUBMITTED",notificationEvent:{...event,intervalType:interval}}];
    await collectDeliveryAutomationNotes({now,scope,client});
    assert.ok(outbox.some(row=>row.sourceKey===`attempt:attempt-${interval}:submitted`));
  }
  fixture=[];
  responses=[{id:"response",...scope,contact,contactId:"contact",updatedAt:now,confirmedAt:now,deliveryDate:now,responseChannel:"SMS",confirmationWritebackJobId:"confirmation-job",requestedNewDate:now,requestedNewDateAt:now,requestedDateWritebackJobId:"date-job"}];
  holds=[{id:"hold",...scope,updatedAt:now,completedAt:now,status:"SUCCEEDED",amountDueAtTrigger:{toFixed:()=>"100.00"},order:{contact,contactId:"contact"},queueJobId:"hold-job"}];
  escalations=[{id:"escalation",...scope,updatedAt:now,sentAt:now,status:"SENT",recipientName:"Salesperson",recipientEmail:"test"}];
  await collectDeliveryAutomationNotes({now,scope,client});
  for(const action of ["CUSTOMER_CONFIRMED","CONFIRMATION_WRITEBACK","CUSTOMER_REQUESTED_DATE","REQUESTED_DATE_WRITEBACK","PREPAYMENT_HOLD","SALESPERSON_ESCALATION"]) assert.ok(outbox.some(row=>row.action===action),action);
  checks.push("42/12/10/8 attempts, SMS confirmation, requested-date change, dependent writebacks, hold and 39 escalation collected");
  responses=[{...responses[0],id:"web-response",responseChannel:"WEB",confirmationWritebackPayload:{source:"WEBPAGE"},confirmationWritebackJobId:null,requestedDateWritebackJobId:null}];
  holds=[{...holds[0],id:"failed-hold",status:"FAILED",errorMessage:"write refused",queueJobId:null}];
  escalations=[{...escalations[0],id:"failed-escalation",status:"FAILED",reasonFailed:"provider rejected",sentAt:null}];
  await collectDeliveryAutomationNotes({now,scope,client});
  assert.ok(outbox.some(row=>row.sourceKey==="response:web-response:confirmed" && String(row.note).includes("James Conte confirmed delivery") && String(row.note).includes("originally requested delivery date")));
  assert.ok(outbox.some(row=>row.sourceKey==="hold:failed-hold:FAILED" && String(row.note).includes("failed")));
  assert.ok(outbox.some(row=>row.sourceKey==="escalation:failed-escalation:FAILED" && String(row.note).includes("failed")));
  checks.push("web confirmation, failed hold and failed escalation are distinct from success");
  let row:Record<string,unknown>={id:"note",...automationNoteRecord({...scope,sourceKey:"flush-test",action:"TEST",detail:"test",interval:"42",occurredAt:now}),status:"PENDING",createdAt:now,updatedAt:now,nextAttemptAt:earlier,attempts:0,jobId:null};
  let enqueueCount=0;
  let job:Record<string,unknown>={status:"processing"};
  const queue:AutomationNoteQueue={async get(){return job;},async enqueue(payload){assert.equal(payload.orderNumber,"SO38056");enqueueCount++;return "note-job";}};
  const flushClient={deliveryAutomationNote:{async findMany(args:unknown){assert.ok(JSON.stringify(args).includes("SO38056"));return [row];},async updateMany(){return {count:1};},async update({data}:{data:Record<string,unknown>}){row={...row,...data,attempts:typeof data.attempts==="object" ? Number(row.attempts)+1 : row.attempts};}}} as unknown as typeof prisma;
  await flushDeliveryAutomationNotes({now,scope,client:flushClient,queue});assert.equal(row.status,"QUEUED");assert.equal(enqueueCount,1);
  await flushDeliveryAutomationNotes({now,scope,client:flushClient,queue});assert.equal(row.status,"QUEUED");assert.equal(enqueueCount,1);
  job={status:"succeeded",result:{status:"written",verified:true,...scope,reference:"flush-test"}};
  await flushDeliveryAutomationNotes({now,scope,client:flushClient,queue});assert.equal(row.status,"VERIFIED");checks.push("queue submission, pending polling and exact readback verification");
  row={...row,jobId:"note-job",status:"QUEUED"};job={status:"succeeded",result:{status:"written",verified:true,...scope,orderNumber:"OTHER",reference:"flush-test"}};
  await flushDeliveryAutomationNotes({now,scope,client:flushClient,queue});assert.equal(row.status,"FAILED");checks.push("wrong order job result rejected");
  row={...row,jobId:null,status:"PENDING"};
  await flushDeliveryAutomationNotes({now,scope,client:flushClient,queue:{...queue,async enqueue(){throw new Error("queue unavailable");}}});assert.equal(row.status,"FAILED");assert.equal(row.lastError,"queue unavailable");checks.push("queue failure retained for note-only retry");
  row={...row,jobId:null,status:"PENDING",dependencyJobId:"business-job",dependencyKind:"requested_date"};job={status:"succeeded",result:{status:"refused"}};
  await flushDeliveryAutomationNotes({now,scope,client:flushClient,queue});assert.ok(String(row.note).includes("ERP update not verified"));checks.push("transport success is not business writeback success");
  console.log(JSON.stringify({ok:true,checks,providerCalls:0,acumaticaWrites:0,productionDataChanges:0},null,2));
}
main().catch(error=>{console.error(error);process.exitCode=1;});

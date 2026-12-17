import { prisma } from "@/lib/prisma";
import { automationNoteRecord, automationContactName, automationTouchLabel, automationDate,
  automationDependencyOutcome, AUTOMATION_NOTE_INTERVALS, type AutomationNoteInput } from "./deliveryAutomationNoteCopy";
import { formatOrderGroup } from "./helpers";

type Scope = {orderType:string;orderNumber:string};
type Options = {now?:Date;scope?:Scope;client?:typeof prisma;startAt?:Date};
type QueueJob = Record<string,unknown>;
const object = (value:unknown):Record<string,unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string,unknown> : {};
const names = {select:{firstName:true,lastName:true,displayName:true,companyName:true}} as const;
const orderInclude = {contact:names} as const;

// Cursor collection only observes durable evidence. It never sends customers or changes ERP business fields.
export async function collectDeliveryAutomationNotes(options:Options={}) {
  const db=options.client ?? prisma, now=options.now ?? new Date();
  const scope=options.scope;
  let startedAt=now;
  const persist=async(input:AutomationNoteInput) => {
    if(scope && (input.orderType!==scope.orderType || input.orderNumber!==scope.orderNumber)) throw new Error("Note scope mismatch");
    if(input.occurredAt < startedAt) return;
    await db.deliveryAutomationNote.upsert({where:{sourceKey:input.sourceKey},create:automationNoteRecord(input),update:{}});
  };
  const sources = ["attempts","groupAttempts","responses","holds","escalations"] as const;
  let inspected=0;
  for(const source of sources) {
    const sourceName=`${source}${scope ? `:${scope.orderType}/${scope.orderNumber}` : ""}`;
    if(options.startAt && !scope) throw new Error("Historical note collection requires an explicit order scope");
    const start=options.startAt ?? now;
    const cursor=await db.deliveryAutomationNoteCursor.upsert({where:{source:sourceName},create:{source:sourceName,since:start,startedAt:start},update:{}});
    startedAt=cursor.startedAt;
    const window={AND:[{OR:[{updatedAt:{gt:cursor.since}},{updatedAt:cursor.since,id:{gt:cursor.lastId}}]},{updatedAt:{lte:now}}]};
    const identity=scope ? {orderType:scope.orderType,orderNumber:scope.orderNumber} : {};
    const base={orderBy:[{updatedAt:"asc" as const},{id:"asc" as const}],take:200};
    let last:{id:string;updatedAt:Date}|undefined;
    if(source==="attempts") {
      const rows=await db.notificationAttempt.findMany({...base,where:{...window,notificationEvent:{...identity,intervalType:{in:AUTOMATION_NOTE_INTERVALS as ("DAY_42"|"DAY_14"|"DAY_12"|"DAY_10"|"DAY_8")[]}}},
        include:{notificationEvent:{include:{order:{include:orderInclude},contact:names,orderDeliveryGroup:true}}}});
      for(const row of rows) {
        last=row;inspected++;
        if(row.controlledRecipientMode || row.forcedContactEligibility || row.suppressedRecipient) continue;
        const e=row.notificationEvent, touch=automationTouchLabel(e);
        const group=formatOrderGroup(e.order.buyerGroup,e.orderType);
        const common={orderType:e.orderType,orderNumber:e.orderNumber,interval:touch.interval,contactId:e.contactId,
          contactName:automationContactName(e.contact),channel:row.channel,recipient:row.recipient};
        if(row.sentAt && row.externalMessageId) await persist({...common,sourceKey:`attempt:${row.id}:submitted`,action:"NOTIFICATION_SUBMITTED",occurredAt:row.sentAt,
          detail:`${touch.label}${group ? ` (${group})` : ""} submitted for delivery ${automationDate(e.deliveryDate)}.`});
        if(row.status==="FAILED") await persist({...common,sourceKey:`attempt:${row.id}:failed`,action:"NOTIFICATION_FAILED",occurredAt:row.updatedAt,
          detail:`${touch.label} failed or provider outcome could not be verified. ${row.errorMessage ?? row.providerCode ?? "Inspect provider status."}`});
      }
    } else if(source==="groupAttempts") {
      const rows=await db.deliveryNotificationGroupAttempt.findMany({...base,where:{...window,group:{intervalType:{in:["DAY_42","DAY_14","DAY_12","DAY_10","DAY_8"]},
        ...(scope ? {members:{some:{notificationEvent:identity}}} : {})}},include:{group:{include:{members:{include:{notificationEvent:{include:{contact:names,order:{include:orderInclude}}}}}}}}});
      for(const row of rows) {
        last=row;inspected++;
        if(!row.productionEligibilityVerified) continue;
        if(scope && row.group.members.some(member => member.notificationEvent.orderType!==scope.orderType || member.notificationEvent.orderNumber!==scope.orderNumber)) {
          throw new Error("Grouped note would touch a non-scoped order");
        }
        for(const member of row.group.members) {
          const e=member.notificationEvent;
          if(scope && (e.orderType!==scope.orderType || e.orderNumber!==scope.orderNumber)) throw new Error("Grouped note would touch a non-scoped order");
          const touch=automationTouchLabel(e);
          const common={orderType:e.orderType,orderNumber:e.orderNumber,interval:touch.interval,contactId:e.contactId,contactName:automationContactName(e.contact),channel:row.channel,recipient:row.recipient};
          if(row.submittedAt && row.externalMessageId) await persist({...common,sourceKey:`group:${row.id}:${e.id}:submitted`,action:"NOTIFICATION_SUBMITTED",occurredAt:row.submittedAt,
            detail:`${touch.label} submitted in a combined notification for delivery ${automationDate(e.deliveryDate)}.`});
          if(["FAILED","RECONCILIATION_REQUIRED"].includes(row.status)) await persist({...common,sourceKey:`group:${row.id}:${e.id}:failed`,action:"NOTIFICATION_FAILED",occurredAt:row.updatedAt,
            detail:`Combined ${touch.label} failed or provider outcome is unverified. ${row.errorMessage ?? "Inspect provider status."}`});
        }
      }
    } else if(source==="responses") {
      const rows=await db.deliveryConfirmation.findMany({...base,where:{...window,...identity},include:{contact:names,order:{select:{originalConfirmedDeliveryDate:true}}}});
      for(const row of rows) {
        last=row;inspected++;
        const common={orderType:row.orderType,orderNumber:row.orderNumber,interval:"42/41/40",contactId:row.contactId,contactName:automationContactName(row.contact)};
        const payload=object(row.confirmationWritebackPayload);
        if(row.confirmedAt) await persist({...common,sourceKey:`response:${row.id}:confirmed`,action:"CUSTOMER_CONFIRMED",occurredAt:row.confirmedAt,
          confirmationPolicy: { deliveryDate: row.deliveryDate, originalConfirmedDeliveryDate: row.order?.originalConfirmedDeliveryDate ?? null },
          detail:`Customer confirmed delivery ${automationDate(row.deliveryDate)} through ${String(payload.source ?? (row.responseChannel==="SMS" ? "SMS" : "WEBPAGE"))}.`});
        if(row.confirmedAt && row.confirmationWritebackJobId) await persist({...common,sourceKey:`writeback:${row.confirmationWritebackJobId}`,action:"CONFIRMATION_WRITEBACK",occurredAt:row.confirmedAt,
          detail:"Customer confirmation attributes CONFIRMVIA / CONFIRMWTH.",dependencyJobId:row.confirmationWritebackJobId,dependencyKind:"confirmation"});
        if(row.requestedNewDate && row.requestedNewDateAt) await persist({...common,sourceKey:`response:${row.id}:date:${row.requestedNewDateAt.toISOString()}`,action:"CUSTOMER_REQUESTED_DATE",occurredAt:row.requestedNewDateAt,
          detail:`Customer requested delivery date change from ${automationDate(row.deliveryDate)} to ${automationDate(row.requestedNewDate)}.`});
        if(row.requestedNewDate && row.requestedDateWritebackJobId) await persist({...common,sourceKey:`writeback:${row.requestedDateWritebackJobId}`,action:"REQUESTED_DATE_WRITEBACK",occurredAt:row.requestedNewDateAt ?? row.updatedAt,
          detail:`Delivery line requested-date update from ${automationDate(row.deliveryDate)} to ${automationDate(row.requestedNewDate)}.`,dependencyJobId:row.requestedDateWritebackJobId,dependencyKind:"requested_date"});
        for(const [kind,error,status] of [["confirmation",row.confirmationWritebackError,row.confirmationWritebackStatus],["requested date",row.requestedDateWritebackError,row.requestedDateWritebackStatus]]) {
          if(error && ["enqueue_failed","enqueue_pending"].includes(status ?? "")) await persist({...common,sourceKey:`response:${row.id}:${kind}:enqueue_failed`,action:"WRITEBACK_ENQUEUE_FAILED",occurredAt:row.updatedAt,
            detail:`${kind} ERP update could not be queued: ${error}`});
        }
      }
    } else if(source==="holds") {
      const rows=await db.deliveryOrderHoldAction.findMany({...base,where:{...window,...identity},include:{order:{include:orderInclude}}});
      for(const row of rows) {
        last=row;inspected++;
        if(!["SUCCEEDED","FAILED"].includes(row.status)) continue;
        await persist({sourceKey:`hold:${row.id}:${row.status}`,orderType:row.orderType,orderNumber:row.orderNumber,interval:"8",action:"PREPAYMENT_HOLD",
          contactName:automationContactName(row.order.contact),contactId:row.order.contactId,occurredAt:row.completedAt ?? row.updatedAt,
          detail:`Prepayment hold ${row.status==="SUCCEEDED" ? "processed" : "failed"}; balance at trigger $${row.amountDueAtTrigger.toFixed(2)}.${row.errorMessage ? ` ${row.errorMessage}` : ""}`,
          dependencyJobId:row.queueJobId,dependencyKind:row.queueJobId ? "hold" : null});
      }
    } else {
      const rows=await db.internalNotificationEvent.findMany({...base,where:{...window,...identity,purpose:"DELIVERY_CONFIRMATION_NO_RESPONSE"}});
      for(const row of rows) {
        last=row;inspected++;
        if(!["SENT","FAILED"].includes(row.status)) continue;
        await persist({sourceKey:`escalation:${row.id}:${row.status}`,orderType:row.orderType,orderNumber:row.orderNumber,interval:"39",action:"SALESPERSON_ESCALATION",
          contactName:row.recipientName ?? "Salesperson",channel:"EMAIL",recipient:row.recipientEmail,occurredAt:row.sentAt ?? row.updatedAt,
          detail:`39-day no-response salesperson escalation ${row.status==="SENT" ? "submitted" : "failed"}.${row.reasonFailed ? ` ${row.reasonFailed}` : ""}`});
      }
    }
    if(last) await db.deliveryAutomationNoteCursor.updateMany({where:{source:sourceName,since:cursor.since,lastId:cursor.lastId},data:{since:last.updatedAt,lastId:last.id}});
  }
  return {inspected};
}

export type AutomationNoteQueue = { get(jobId:string):Promise<QueueJob>; enqueue(payload:{orderType:string;orderNumber:string;reference:string;note:string}):Promise<string> };
export function automationNoteQueue():AutomationNoteQueue {
  const base=process.env.MLD_QUEUE_BASE_URL?.trim().replace(/\/+$/,"");
  const token=process.env.MLD_QUEUE_TOKEN?.trim();
  if(!base || !token) throw new Error("Queue credentials unavailable for order notes");
  const url=/^https?:\/\//i.test(base) ? base : `https://${base}`;
  const request=async(path:string,body?:unknown) => {
    const response=await fetch(`${url}${path}`,{method:body ? "POST" : "GET",headers:{Authorization:`Bearer ${token}`,"Content-Type":"application/json"},
      ...(body ? {body:JSON.stringify(body)} : {}),cache:"no-store",signal:AbortSignal.timeout(15000)});
    if(!response.ok) throw new Error(`Order note queue HTTP ${response.status}`);
    return object(await response.json());
  };
  return {get:async id=>request(`/api/erp/jobs/${encodeURIComponent(id)}`),enqueue:async payload=>{
    const result=await request("/api/erp/jobs/delivery/order-note",payload);
    if(typeof result.jobId!=="string") throw new Error("Order note enqueue response missing jobId");
    return result.jobId;
  }};
}

export async function flushDeliveryAutomationNotes(options:Options & {queue?:AutomationNoteQueue}={}) {
  const db=options.client ?? prisma, now=options.now ?? new Date();
  const rows=await db.deliveryAutomationNote.findMany({where:{status:{in:["PENDING","QUEUED","FAILED"]},nextAttemptAt:{lte:now},
    ...(options.scope ?? {})},orderBy:{createdAt:"asc"},take:100});
  if(!rows.length) return {checked:0,verified:0,failed:0};
  const queue=options.queue ?? automationNoteQueue();
  let verified=0,failed=0;
  for(const row of rows) {
    const next=new Date(now.getTime()+Math.min(3600000,60000*2**Math.min(row.attempts,6)));
    const claimed=await db.deliveryAutomationNote.updateMany({where:{id:row.id,updatedAt:row.updatedAt,nextAttemptAt:{lte:now}},data:{nextAttemptAt:new Date(now.getTime()+120000)}});
    if(claimed.count!==1) continue;
    try {
      if(row.jobId) {
        const job=await queue.get(row.jobId), result=object(job.result);
        if(job.status==="succeeded" && ["written","already_written"].includes(String(result.status)) && result.verified===true &&
          result.orderType===row.orderType && result.orderNumber===row.orderNumber && result.reference===row.sourceKey) {
          await db.deliveryAutomationNote.update({where:{id:row.id},data:{status:"VERIFIED",verifiedAt:now,lastError:null}});verified++;continue;
        }
        if(!["failed","resolved","succeeded"].includes(String(job.status))) continue;
        await db.deliveryAutomationNote.update({where:{id:row.id},data:{status:"FAILED",jobId:null,nextAttemptAt:next,lastError:"Note job failed or readback unverified"}});failed++;continue;
      }
      let note=row.note;
      if(row.dependencyJobId) {
        const job=await queue.get(row.dependencyJobId);
        const outcome=automationDependencyOutcome(row.dependencyKind,job);
        if(!outcome.terminal) continue;
        note=`${note} ${outcome.detail}`;
      }
      const jobId=await queue.enqueue({orderType:row.orderType,orderNumber:row.orderNumber,reference:row.sourceKey,note});
      await db.deliveryAutomationNote.update({where:{id:row.id},data:{status:"QUEUED",jobId,note,dependencyJobId:null,attempts:{increment:1},nextAttemptAt:next,lastError:null}});
    } catch(error) {
      await db.deliveryAutomationNote.update({where:{id:row.id},data:{status:"FAILED",attempts:{increment:1},nextAttemptAt:next,lastError:(error instanceof Error ? error.message : String(error)).slice(0,1000)}});failed++;
    }
  }
  return {checked:rows.length,verified,failed};
}

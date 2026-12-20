import type {PhoneView, RunView} from "./api";

export function separate(a:PhoneView,b:PhoneView) {
  return a.id!==b.id && !!a.serial && !!b.serial && a.serial!==b.serial && !(a.cloud && a.cloud===b.cloud);
}

// Only count a fresh, completed run on this test account. A newer failure
// invalidates an older success. The operator still needs to inspect its trace.
export function latestCheck(runs:RunView[],phone:string,account:string,skill:string,start:number){
  return runs.filter(r=>r.phoneId===phone && r.accountId===account && r.skillId===skill &&
    r.startedAt!=null && r.startedAt>=start && r.endedAt!=null && r.endedAt>=r.startedAt &&
    ["done","failed"].includes(r.status)).sort((a,b)=>b.endedAt!-a.endedAt!)[0];
}

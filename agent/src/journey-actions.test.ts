import { expect, test } from "bun:test";
import { parseChat } from "../planner/chat";

test("changing the label cannot change the open action target", () => {
  for(const label of ["看看这组数据","打开","分发"]){
    const action={kind:"open",page:"space",spaceId:"ops",tab:"accounts",accountId:"a2",label};
    expect(parseChat(JSON.stringify({text:"好",action})).action).toMatchObject(action);
  }
  const action={kind:"open",page:"phones",phoneId:"B",accountId:"a2",tab:"acct",label:"检查设备"};
  expect(parseChat(JSON.stringify({text:"好",action})).action).toMatchObject(action);
});

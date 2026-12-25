/**
 * 引擎进程入口（契约 §1）：stdin/stdout 上的 JSON-RPC。
 *
 * 进程里没有 adb、没有到手机的 socket：设备动作只能作为请求发给宿主。
 * 用法：由宿主 spawn 这个进程，然后把 `engine.hello` 发到它的 stdin。
 */

import process from "node:process";
import { createEngine } from "./engine.ts";
import { observeEngineTransport } from "../../src/models/pi-client.ts";

observeEngineTransport();
createEngine(process.stdin, process.stdout);

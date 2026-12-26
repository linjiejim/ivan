/**
 * 进程级单例：配置 + 应用库。
 */
import { type Config, loadConfig } from "@ivan/core/config";
import { type AppDbHandle, openAppDb } from "@ivan/db";

let handle: { cfg: Config; app: AppDbHandle; persist?: () => Promise<void> } | undefined;

export function env() {
  if (!handle) {
    const cfg = loadConfig();
    handle = { cfg, app: openAppDb(cfg.appDbPath) };
  }
  return handle;
}

/** 容器和测试可注入已打开的连接。容器对话流结束时也要确认落盘。 */
export function bindServer(cfg: Config, app: AppDbHandle, persist?: () => Promise<void>) {
  handle = { cfg, app, persist };
}

export const setEnvForTest = bindServer;

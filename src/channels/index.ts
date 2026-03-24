import type { Logger } from "pino";

import type { ChannelAdapter, ChannelRuntimeState, LoadedConfig } from "../types.js";
import { FeishuChannel } from "./feishu-channel.js";
import { WeChatChannel } from "./wechat-channel.js";

export function createChannels(
  config: LoadedConfig,
  logger: Logger,
  onStateChange?: (state: ChannelRuntimeState) => void,
): ChannelAdapter[] {
  return [
    new FeishuChannel(config, logger),
    new WeChatChannel(config, logger, onStateChange),
  ];
}

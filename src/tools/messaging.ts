import { z } from 'zod';
import { tool } from '@anthropic-ai/claude-agent-sdk';

export type ChannelHandler = {
  send(target: string, message: string, opts?: { media?: string; replyTo?: string; threadId?: number }): Promise<{ id: string; chatId: string }>;
  edit(messageId: string, message: string, chatId?: string): Promise<void>;
  delete(messageId: string, chatId?: string): Promise<void>;
  typing?(chatId: string): Promise<void>;
};

// registry for channel handlers (populated at runtime)
const channelHandlers = new Map<string, ChannelHandler>();

export function registerChannelHandler(channel: string, handler: ChannelHandler): void {
  channelHandlers.set(channel, handler);
}

export function getChannelHandler(channel: string): ChannelHandler | undefined {
  return channelHandlers.get(channel);
}

// console fallback handler
const consoleHandler: ChannelHandler = {
  async send(target, message) {
    console.error(`[message:send:${target}] ${message}`);
    return { id: `console-${Date.now()}`, chatId: target };
  },
  async edit(messageId, message) {
    console.error(`[message:edit:${messageId}] ${message}`);
  },
  async delete(messageId) {
    console.error(`[message:delete:${messageId}]`);
  },
};

function getHandler(channel: string): ChannelHandler {
  return channelHandlers.get(channel) || consoleHandler;
}

export const messageTool = tool(
  'message',
  'Send, edit, or delete Telegram messages',
  {
    action: z.enum(['send', 'edit', 'delete']),
    channel: z.string().describe('Channel name: telegram'),
    target: z.string().optional().describe('Recipient ID, chat ID, or channel ID'),
    message: z.string().optional().describe('Message content (for send/edit). Write plain text or markdown. Formatting is converted automatically per channel.'),
    messageId: z.string().optional().describe('Message ID to edit or delete'),
    chatId: z.string().optional().describe('Chat ID (required for edit/delete on some channels)'),
    media: z.string().optional().describe('Path to media file to attach'),
    replyTo: z.string().optional().describe('Message ID to reply to'),
    threadId: z.number().optional().describe('Telegram topic id; set automatically for your own session'),
  },
  async (args) => {
    const handler = getHandler(args.channel);

    try {
      switch (args.action) {
        case 'send': {
          const target = args.target || args.chatId;
          if (!target || !args.message) {
            return {
              content: [{ type: 'text', text: 'Error: target and message required for send' }],
              isError: true,
            };
          }
          const result = await handler.send(target, args.message, {
            media: args.media,
            replyTo: args.replyTo,
            threadId: args.threadId,
          });
          return {
            content: [{ type: 'text', text: `Message sent. ID: ${result.id}` }],
          };
        }

        case 'edit': {
          if (!args.messageId || !args.message) {
            return {
              content: [{ type: 'text', text: 'Error: messageId and message required for edit' }],
              isError: true,
            };
          }
          await handler.edit(args.messageId, args.message, args.chatId || args.target);
          return {
            content: [{ type: 'text', text: `Message ${args.messageId} edited` }],
          };
        }

        case 'delete': {
          if (!args.messageId) {
            return {
              content: [{ type: 'text', text: 'Error: messageId required for delete' }],
              isError: true,
            };
          }
          await handler.delete(args.messageId, args.chatId || args.target);
          return {
            content: [{ type: 'text', text: `Message ${args.messageId} deleted` }],
          };
        }

        default:
          return {
            content: [{ type: 'text', text: `Unknown action: ${args.action}` }],
            isError: true,
          };
      }
    } catch (err: any) {
      const msg = err?.description || err?.message || String(err);
      console.error(`[message tool] ${args.action} on ${args.channel} failed:`, msg);
      return {
        content: [{ type: 'text', text: `Error: ${msg}` }],
        isError: true,
      };
    }
  }
);

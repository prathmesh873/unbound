import { handleWebhook } from '../_lib/webhook/handler.js';

export const onRequestPost = (ctx) => handleWebhook(ctx);

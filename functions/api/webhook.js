import { handleWebhook } from '../_lib/handlers.js';

export const onRequestPost = (ctx) => handleWebhook(ctx);

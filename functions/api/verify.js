import { handleVerify } from '../_lib/handlers.js';

export const onRequestPost = (ctx) => handleVerify(ctx);

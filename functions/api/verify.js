import { handleVerify } from '../_lib/membership/handlers.js';

export const onRequestPost = (ctx) => handleVerify(ctx);

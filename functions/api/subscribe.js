import { handleSubscribe } from '../_lib/membership/handlers.js';

export const onRequestPost = (ctx) => handleSubscribe(ctx);

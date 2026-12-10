import { handleCheckout } from '../../../_lib/events/public.js';

export const onRequestPost = (ctx) => handleCheckout(ctx);

import { handleCheckout } from '../../../_lib/handlers_events.js';

export const onRequestPost = (ctx) => handleCheckout(ctx);

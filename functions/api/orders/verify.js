import { handleOrderVerify } from '../../_lib/handlers_events.js';

export const onRequestPost = (ctx) => handleOrderVerify(ctx);

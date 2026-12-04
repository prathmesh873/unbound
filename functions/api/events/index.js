import { handleEventsList } from '../../_lib/handlers_events.js';

export const onRequestGet = (ctx) => handleEventsList(ctx);

import { handleAdminEventsList, handleAdminEventSave } from '../../../_lib/handlers_events.js';

export const onRequestGet = (ctx) => handleAdminEventsList(ctx);
export const onRequestPost = (ctx) => handleAdminEventSave(ctx);

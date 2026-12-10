import { handleAdminEventsList, handleAdminEventSave } from '../../../_lib/events/admin.js';

export const onRequestGet = (ctx) => handleAdminEventsList(ctx);
export const onRequestPost = (ctx) => handleAdminEventSave(ctx);

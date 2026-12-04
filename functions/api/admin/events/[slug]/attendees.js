import { handleAdminAttendees } from '../../../../_lib/handlers_events.js';

export const onRequestGet = (ctx) => handleAdminAttendees(ctx);

import { handleAdminAttendees } from '../../../../_lib/events/admin.js';

export const onRequestGet = (ctx) => handleAdminAttendees(ctx);

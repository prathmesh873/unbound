import { handleAdminManualTicket } from '../../../../_lib/events/admin_tools.js';

export const onRequestPost = (ctx) => handleAdminManualTicket(ctx);

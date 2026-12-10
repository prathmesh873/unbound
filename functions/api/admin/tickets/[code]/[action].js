import { handleAdminTicketAction } from '../../../../_lib/events/admin_tools.js';

export const onRequestPost = (ctx) => handleAdminTicketAction(ctx);

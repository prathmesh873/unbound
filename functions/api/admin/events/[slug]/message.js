import { handleAdminMessage } from '../../../../_lib/events/admin_tools.js';

export const onRequestPost = (ctx) => handleAdminMessage(ctx);

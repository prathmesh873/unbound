import { handleAdminPlayoImport } from '../../../../_lib/events/admin_tools.js';

export const onRequestPost = (ctx) => handleAdminPlayoImport(ctx);

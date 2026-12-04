import { handleTicketQr } from '../../../_lib/handlers_events.js';

// Same image as /qr. Kept so QR links in emails sent earlier (which end in .png) keep working.
export const onRequestGet = (ctx) => handleTicketQr(ctx);

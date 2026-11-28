'use strict';

/**
 * Instagram Graph API service
 *
 * All calls go to: https://graph.instagram.com/v21.0
 *
 * Functions:
 *   createMediaContainer  — POST /{ig-user-id}/media
 *   publishContainer      — POST /{ig-user-id}/media_publish
 *   sendPrivateReply      — POST /{comment-id}/replies
 *   refreshLongLivedToken — GET /refresh_access_token (manual token refresh)
 */

const axios = require('axios');

const IG_USER   = () => process.env.IG_BUSINESS_ACCOUNT_ID?.trim();
const TOKEN     = () => process.env.IG_ACCESS_TOKEN?.trim();

/**
 * Dynamically selects the Graph API host:
 * - If the token starts with 'IG' (Instagram User Token), use graph.instagram.com
 * - If the token starts with 'EA' (Facebook Page/User Token from Meta Explorer), use graph.facebook.com
 */
const BASE_URL  = () => {
  const token = TOKEN();
  if (token && token.startsWith('IG')) {
    return 'https://graph.instagram.com/v21.0';
  }
  return 'https://graph.facebook.com/v21.0';
};

// ─── Helper ───────────────────────────────────────────────────────────────────
function igError(context, err) {
  const detail = err.response?.data?.error?.message || err.message;
  const error  = new Error(`[IG:${context}] ${detail}`);
  error.status = err.response?.status || 500;
  return error;
}

// ─── Create a media container ─────────────────────────────────────────────────
/**
 * Step 1 of the two-step publish flow.
 * @param {string} mediaUrl  Publicly accessible image or video URL
 * @param {string} caption
 * @param {boolean} isReel   True if publishing an Instagram Reel (9:16 video)
 * @returns {Promise<string>} containerId
 */
async function createMediaContainer(mediaUrl, caption, isReel = false) {
  try {
    const params = {
      caption,
      access_token: TOKEN(),
    };

    if (isReel) {
      params.media_type = 'REELS';
      params.video_url  = mediaUrl;
    } else {
      params.image_url  = mediaUrl;
    }

    const res = await axios.post(`${BASE_URL()}/${IG_USER()}/media`, null, { params });
    return res.data.id;
  } catch (err) {
    throw igError('createContainer', err);
  }
}

// ─── Publish the container ────────────────────────────────────────────────────
/**
 * Step 2 of the two-step publish flow.
 * Instagram needs a short wait after container creation before publishing
 * (typically instant, but we poll with a small back-off for safety).
 *
 * @param {string} containerId
 * @returns {Promise<string>} ig_media_id of the published post
 */
async function publishContainer(containerId) {
  // Poll container status — must be FINISHED before publishing
  await waitForContainerReady(containerId);

  try {
    const res = await axios.post(`${BASE_URL()}/${IG_USER()}/media_publish`, null, {
      params: {
        creation_id:  containerId,
        access_token: TOKEN(),
      },
    });
    return res.data.id;
  } catch (err) {
    throw igError('publishContainer', err);
  }
}

/**
 * Poll the container's STATUS field until it's FINISHED or ERROR.
 * Retries up to 25 times with 3-second gaps (75 seconds max).
 * Videos (Reels) take much longer to process than images.
 */
async function waitForContainerReady(containerId) {
  const MAX_ATTEMPTS = 25;
  const DELAY_MS     = 3000;

  for (let i = 0; i < MAX_ATTEMPTS; i++) {
    const res = await axios.get(`${BASE_URL()}/${containerId}`, {
      params: { fields: 'status_code', access_token: TOKEN() },
    });

    const status = res.data.status_code;
    if (status === 'FINISHED') return;
    if (status === 'ERROR')    throw new Error('Instagram media container entered ERROR state during video processing');

    await new Promise((r) => setTimeout(r, DELAY_MS));
  }

  throw new Error('Instagram media container did not reach FINISHED state in time. The video might be too large or Meta servers are slow today.');
}

// ─── Send a private DM to a commenter via their comment ─────────────────────
/**
 * Sends a private DM using the comment_id as the recipient identifier.
 * This bypasses the 'allowed window' restriction — works for ANY Instagram
 * account (followers, non-followers, first-time contacts) without needing
 * Advanced Access / App Review.
 *
 * @param {string} commentId  The Instagram comment ID (from comments API: id field)
 * @param {string} message    The product link / reply text to send
 */
async function sendPrivateReply(commentId, message) {
  try {
    const res = await axios.post(
      `${BASE_URL()}/${IG_USER()}/messages`,
      {
        recipient: { comment_id: commentId },
        message:   { text: message },
      },
      { params: { access_token: TOKEN() } },
    );
    console.log(`[IG] Private reply sent for comment ${commentId} — recipient: ${res.data.recipient_id}`);
  } catch (err) {
    throw igError('sendPrivateReply', err);
  }
}

// ─── Post a public reply on a comment ────────────────────────────────────────
/**
 * Posts a public reply text on the given comment (visible to everyone).
 * Used to notify the commenter publicly that the DM has been sent.
 *
 * @param {string} commentId     The Instagram comment ID to reply to
 * @param {string} username      The commenter's username (for the @mention)
 * @param {string} replyText     The public reply text
 */
async function replyToComment(commentId, username, replyText) {
  try {
    await axios.post(
      `${BASE_URL()}/${commentId}/replies`,
      null,
      {
        params: {
          message:      `@${username} ${replyText}`,
          access_token: TOKEN(),
        },
      },
    );
    console.log(`[IG] Public reply posted on comment ${commentId} for @${username}`);
  } catch (err) {
    // Non-fatal — DM was already sent, just log if public reply fails
    console.warn(`[IG] Public reply failed for comment ${commentId}:`, err.response?.data?.error?.message || err.message);
  }
}

// ─── Subscribe IG account to webhook events ──────────────────────────────────
/**
 * Tells Instagram to send webhook events (comments) for this account to our
 * registered callback URL. Must be called once after deploying.
 * Call GET /api/subscribe-webhook to trigger this.
 */
async function subscribeAccountToWebhook() {
  try {
    const res = await axios.post(
      `${BASE_URL()}/${IG_USER()}/subscribed_apps`,
      null,
      {
        params: {
          subscribed_fields: 'comments,messages',
          access_token:       TOKEN(),
        },
      },
    );
    console.log('[IG] Account subscribed to webhook:', res.data);
    return res.data;
  } catch (err) {
    throw igError('subscribeWebhook', err);
  }
}

// ─── Refresh a long-lived token (manual call) ─────────────────────────────────
/**
 * Exchanges the current long-lived token for a fresh one.
 * Call GET /api/refresh-token from the dashboard before the 60-day window closes.
 * @returns {Promise<{ access_token: string, expires_in: number }>}
 */
async function refreshLongLivedToken() {
  try {
    const token = TOKEN();
    if (token && token.startsWith('IG')) {
      const res = await axios.get('https://graph.instagram.com/refresh_access_token', {
        params: {
          grant_type:   'ig_refresh_token',
          access_token: token,
        },
      });
      return res.data;
    } else {
      const res = await axios.get('https://graph.facebook.com/v21.0/oauth/access_token', {
        params: {
          grant_type:        'fb_exchange_token',
          client_id:         process.env.IG_APP_ID?.trim(),
          client_secret:     process.env.IG_APP_SECRET?.trim(),
          fb_exchange_token: token,
        },
      });
      return res.data;
    }
  } catch (err) {
    throw igError('refreshToken', err);
  }
}

// ─── Delete an Instagram post ────────────────────────────────────────────
/**
 * Deletes a published Instagram post via the Graph API.
 * Note: Instagram only allows deletion of posts published via the API.
 * Errors are caught and returned — never thrown — so Sheet + Cloudinary
 * cleanup still completes even if Instagram deletion is unavailable.
 *
 * @param {string} igMediaId
 * @returns {Promise<{ success: boolean, message: string }>}
 */
async function deleteInstagramPost(igMediaId) {
  try {
    const res = await axios.delete(`${BASE_URL()}/${igMediaId}`, {
      params: { access_token: TOKEN() },
    });
    console.log(`[IG] Post ${igMediaId} deleted from Instagram:`, res.data);
    return { success: true, message: 'Deleted from Instagram' };
  } catch (err) {
    const msg = err.response?.data?.error?.message || err.message;
    console.warn(`[IG] Could not delete post ${igMediaId} from Instagram: ${msg}`);
    return { success: false, message: msg };
  }
}

module.exports = {
  createMediaContainer,
  publishContainer,
  sendPrivateReply,
  replyToComment,
  subscribeAccountToWebhook,
  refreshLongLivedToken,
  deleteInstagramPost,
};

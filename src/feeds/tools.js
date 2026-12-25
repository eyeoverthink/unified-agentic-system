// Agent-tool registrations for the feeds lane.
import { youtubeFeedUrl } from './engine.js';

export function registerFeedTools(registry, { feeds }) {
  if (!registry || !feeds) return;

  registry.register({
    name: 'feeds_subscribe',
    category: 'feeds',
    risk: 'approval',
    description: 'Subscribe to a public RSS/Atom/YouTube feed. Validates parseability with one real fetch before subscribing. Public feeds only — no login scraping, no posting.',
    params: {
      type: 'object',
      properties: {
        url: { type: 'string' },
        youtubeChannelId: { type: 'string' }, youtubePlaylistId: { type: 'string' }, youtubeUser: { type: 'string' },
      },
    },
    run: ({ url, youtubeChannelId, youtubePlaylistId, youtubeUser } = {}) => {
      const finalUrl = url || youtubeFeedUrl({ channelId: youtubeChannelId, playlistId: youtubePlaylistId, user: youtubeUser });
      return feeds.subscribe({ url: finalUrl, actor: 'agent' });
    },
  });

  registry.register({
    name: 'feeds_list',
    category: 'feeds',
    description: 'List feed subscriptions with item counts, poll state, and errors, plus aggregate stats.',
    params: { type: 'object', properties: {} },
    run: () => ({ feeds: feeds.listFeeds(), stats: feeds.stats() }),
  });

  registry.register({
    name: 'feeds_poll',
    category: 'feeds',
    risk: 'approval',
    description: 'Poll one or all active feeds now. Real network fetches; new items are deduplicated by guid/link/title hash.',
    params: { type: 'object', properties: { feedId: { type: 'string' } } },
    run: ({ feedId } = {}) => feeds.poll({ feedId: feedId || null, actor: 'agent' }),
  });

  registry.register({
    name: 'feeds_items',
    category: 'feeds',
    description: 'List feed items newest-first with thumbnails, summaries, and read/flag state.',
    params: {
      type: 'object',
      properties: { feedId: { type: 'string' }, unreadOnly: { type: 'boolean' }, flaggedOnly: { type: 'boolean' }, limit: { type: 'integer' } },
    },
    run: ({ feedId, unreadOnly, flaggedOnly, limit } = {}) => ({
      items: feeds.items({ feedId: feedId || null, read: unreadOnly ? false : null, flagged: flaggedOnly ? true : null, limit: limit || 60 }),
    }),
  });

  registry.register({
    name: 'feeds_mark',
    category: 'feeds',
    description: 'Mark a feed item read/unread or flagged/unflagged.',
    params: {
      type: 'object', required: ['id'],
      properties: { id: { type: 'string' }, read: { type: 'boolean' }, flagged: { type: 'boolean' } },
    },
    run: ({ id, read = null, flagged = null } = {}) => feeds.markItem(id, { read, flagged, actor: 'agent' }),
  });

  registry.register({
    name: 'feeds_unsubscribe',
    category: 'feeds',
    description: 'Unsubscribe from a feed. Items stay in the registry.',
    params: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
    run: ({ id } = {}) => feeds.unsubscribe(id, { actor: 'agent' }),
  });
}

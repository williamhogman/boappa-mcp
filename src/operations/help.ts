import { z } from 'zod'
import { del, get, post, put } from '../api.js'
import { id, nonempty, read, society, write } from '../operation.js'

const conversation = { ...society, conversationId: id }
const base = (societyId: string) => `/assistant/societies/${societyId}`
const path = (a: { societyId: string; conversationId: string }) =>
  `${base(a.societyId)}/conversations/${a.conversationId}`
const news = '/help/platforms/webb/news'
const newsItem = { newsItemId: id }

export const helpOperations = [
  read(
    'assistant.history',
    'List Boappa Assistant conversations. Use the last lastMessageAt as before.',
    { ...society, before: z.int().optional() },
    (a) => get(base(a.societyId) + '/conversations', { before: a.before }),
  ),
  read('assistant.get', 'Read a Boappa Assistant conversation.', conversation, (a) => get(path(a))),
  read('assistant.usage', 'Get weekly Boappa Assistant usage.', society, (a) =>
    get(base(a.societyId) + '/weekly-usage'),
  ),
  write(
    'assistant.ask',
    'Send a question to Boappa Assistant. Consumes the account allowance and stores the conversation. Suggestions are returned without publishing.',
    { ...society, conversationId: id.optional(), question: nonempty },
    ({ societyId, ...body }) => ({
      ...post(base(societyId) + '/answer', body),
      response: 'assistant',
    }),
  ),
  write('assistant.stop', 'Stop a running answer.', conversation, (a) => post(path(a) + '/stop')),
  write('assistant.delete', 'Delete a Boappa Assistant conversation.', conversation, (a) =>
    del(path(a)),
  ),
  write(
    'assistant.outcome',
    'Record the outcome of an existing post proposal. This only records the outcome.',
    {
      ...conversation,
      proposalId: id,
      outcome: z.enum(['published', 'published-after-editing', 'discarded']),
    },
    (a) => put(path(a) + '/proposals/' + a.proposalId, { outcome: a.outcome }),
  ),
  read('news', 'Platform news available to this account.', {}, () => get(news)),
  read('news.header', 'Newest unread platform notice.', {}, () => get(news + '/header')),
  read('news.unread', 'Unread platform news count.', {}, () => get(news + '/unread-count')),
  read('news.get', 'Read a Boappa news article.', newsItem, (a) => get(news + '/' + a.newsItemId)),
  write('news.read', 'Mark a news article read.', newsItem, (a) =>
    put(news + '/' + a.newsItemId + '/read'),
  ),
  write('news.dismiss', 'Dismiss a news article.', newsItem, (a) =>
    put(news + '/' + a.newsItemId + '/dismissal'),
  ),
  read('help.key', 'Find an in-app Boappa guide by help key.', { key: id }, (a) =>
    get('/help/platforms/webb/keys/' + a.key),
  ),
  read('help.guide', 'Read an in-app Boappa guide by slug.', { slug: id }, (a) =>
    get('/help/platforms/webb/guides/' + a.slug),
  ),
  read('help.feedback', 'Check your guide feedback.', { guideId: id }, (a) =>
    get(`/help/guides/${a.guideId}/feedback`),
  ),
  write('help.rate', 'Submit feedback about a guide.', { guideId: id, helped: z.boolean() }, (a) =>
    put(`/help/guides/${a.guideId}/feedback`, { helped: a.helped }),
  ),
]

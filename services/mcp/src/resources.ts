import { ResourceNotFoundError, UriTemplate, type Server } from '@modelcontextprotocol/server';
import { ApiError, type ApiTool, type TutorHubApi } from './api-client.js';
import { errorText } from './errors.js';

export const HELP_ARTICLE_TEMPLATE = 'tutorhub://help/{articleId}';
export const MY_LESSONS_URI = 'tutorhub://me/lessons';

const helpArticle = new UriTemplate(HELP_ARTICLE_TEMPLATE);

/**
 * Read-only context an MCP client can attach for its model: the help center
 * (public) and the caller's own upcoming lessons. Both come from the API, which
 * decides who sees what; `tutorhub://me/lessons` is only listed when the API
 * gives this token `listMyLessons` (students), and reading it runs that tool.
 */
export function registerResources(
  server: Server,
  api: TutorHubApi,
  tools: () => Promise<ApiTool[]>,
): void {
  server.setRequestHandler('resources/list', async () => {
    try {
      const [articles, available] = await Promise.all([api.listHelpArticles(), tools()]);
      const lessons = available.some((tool) => tool.name === 'listMyLessons')
        ? [
            {
              uri: MY_LESSONS_URI,
              name: 'my-lessons',
              title: 'My upcoming lessons',
              description: 'Your upcoming lessons (students only), from listMyLessons.',
              mimeType: 'application/json',
            },
          ]
        : [];
      return {
        resources: [
          ...articles.map((article) => ({
            uri: helpArticle.expand({ articleId: article.id }),
            name: article.id,
            title: article.title,
            mimeType: 'text/markdown',
          })),
          ...lessons,
        ],
      };
    } catch (err) {
      throw new Error(errorText(err), { cause: err });
    }
  });

  server.setRequestHandler('resources/templates/list', () =>
    Promise.resolve({
      resourceTemplates: [
        {
          uriTemplate: HELP_ARTICLE_TEMPLATE,
          name: 'help-article',
          title: 'Help article',
          description: 'One TutorHub help-center article, by id (see resources/list for all).',
          mimeType: 'text/markdown',
        },
      ],
    }),
  );

  server.setRequestHandler('resources/read', async (request) => {
    const { uri } = request.params;

    if (uri === MY_LESSONS_URI) {
      try {
        const response = await api.executeTool('listMyLessons', { include: 'upcoming' });
        return {
          contents: [
            { uri, mimeType: 'application/json', text: JSON.stringify(response.result, null, 2) },
          ],
        };
      } catch (err) {
        throw new Error(errorText(err), { cause: err });
      }
    }

    const articleId = helpArticle.match(uri)?.['articleId'];
    if (typeof articleId !== 'string' || articleId === '') {
      throw new ResourceNotFoundError(uri, `Resource not found: ${uri}`);
    }
    try {
      const article = await api.getHelpArticle(articleId);
      return {
        contents: [
          { uri, mimeType: 'text/markdown', text: `# ${article.title}\n\n${article.body}` },
        ],
      };
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        throw new ResourceNotFoundError(uri, `Help article not found: ${articleId}`);
      }
      throw new Error(errorText(err), { cause: err });
    }
  });
}

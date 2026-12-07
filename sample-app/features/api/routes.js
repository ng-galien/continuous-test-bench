const { sendJson } = require('../../lib/http');
const { shelfBooks, tagCounts } = require('./store');

module.exports = {
  routes: {
    'GET /api/shelves/:shelf/catalog': async ({ res, params }) => sendJson(res, 200, { books: await shelfBooks(params.shelf) }),
    'GET /api/shelves/:shelf/tags': async ({ res, params }) => sendJson(res, 200, { tags: await tagCounts(params.shelf) }),
  },
};

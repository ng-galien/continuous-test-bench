const { pool } = require('../../db');

async function shelfBooks(shelf) {
  const result = await pool.query(
    `select b.id, b.title, b.author,
            coalesce(array_agg(t.name order by lower(t.name)) filter (where t.name is not null), '{}') as tags
       from book b left join book_tag t on t.book_id = b.id
      where b.shelf = $1
      group by b.id
      order by b.title, b.id`,
    [shelf],
  );
  return result.rows.map((row) => ({ id: row.id, title: row.title, author: row.author, href: `/books/${row.id}`, tags: row.tags }));
}

async function tagCounts(shelf) {
  const result = await pool.query(
    `select min(t.name) as name, count(distinct t.book_id)::int as books
       from book_tag t join book b on b.id = t.book_id
      where b.shelf = $1
      group by lower(t.name)
      order by lower(min(t.name))`,
    [shelf],
  );
  return result.rows;
}

module.exports = { shelfBooks, tagCounts };

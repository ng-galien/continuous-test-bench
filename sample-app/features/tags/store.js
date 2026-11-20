const { pool } = require('../../db');

async function bookExists(bookId) {
  const result = await pool.query('select 1 from book where id = $1', [bookId]);
  return result.rowCount > 0;
}

async function bookTags(bookId) {
  const result = await pool.query('select name from book_tag where book_id = $1 order by lower(name)', [bookId]);
  return result.rows.map((row) => row.name);
}

async function addTag(bookId, name) {
  const result = await pool.query(
    'insert into book_tag (book_id, name) values ($1, $2) on conflict do nothing returning name',
    [bookId, name],
  );
  return result.rowCount > 0;
}

async function removeTag(bookId, name) {
  const result = await pool.query('delete from book_tag where book_id = $1 and lower(name) = lower($2)', [bookId, name]);
  return result.rowCount > 0;
}

async function shelfTags(shelf) {
  const result = await pool.query(
    `select min(t.name) as name, count(distinct t.book_id)::int as books
       from book_tag t join book b on b.id = t.book_id
      where b.shelf = $1
      group by lower(t.name)
      order by lower(min(t.name))`,
    [shelf],
  );
  return result.rows.map((row) => ({ name: row.name, books: row.books }));
}

async function taggedBooks(shelf, name) {
  const result = await pool.query(
    `select b.id, b.title, b.author
       from book b join book_tag t on t.book_id = b.id
      where b.shelf = $1 and lower(t.name) = lower($2)
      order by b.title, b.author, b.id`,
    [shelf, name],
  );
  return result.rows;
}

module.exports = { bookExists, bookTags, addTag, removeTag, shelfTags, taggedBooks };

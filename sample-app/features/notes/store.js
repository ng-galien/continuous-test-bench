const { pool } = require('../../db');

async function bookExists(bookId) {
  const result = await pool.query('select 1 from book where id = $1', [bookId]);
  return result.rowCount > 0;
}

async function bookNotes(bookId) {
  const result = await pool.query(
    'select id, text, created_at from note where book_id = $1 order by created_at desc, id desc',
    [bookId],
  );
  return result.rows.map((row) => ({ id: row.id, text: row.text, createdAt: row.created_at }));
}

async function addNote(bookId, text) {
  const result = await pool.query(
    'insert into note (book_id, text) values ($1, $2) returning id, text, created_at',
    [bookId, text],
  );
  const row = result.rows[0];
  return { id: row.id, text: row.text, createdAt: row.created_at };
}

async function removeNote(bookId, noteId) {
  const result = await pool.query('delete from note where book_id = $1 and id = $2', [bookId, noteId]);
  return result.rowCount > 0;
}

module.exports = { bookExists, bookNotes, addNote, removeNote };

const { pool } = require('../../db');

async function currentLoan(bookId) {
  const result = await pool.query(
    `select b.id as book_id, l.borrower, l.lent_at
       from book b left join loan l on l.book_id = b.id and l.returned_at is null
      where b.id = $1`,
    [bookId],
  );
  const row = result.rows[0];
  if (!row) return undefined;
  return row.borrower ? { borrower: row.borrower, lentAt: row.lent_at } : null;
}

async function lend(bookId, borrower) {
  const result = await pool.query(
    `insert into loan (book_id, borrower)
     select id, $2 from book where id = $1
     on conflict (book_id) where returned_at is null do nothing
     returning borrower, lent_at`,
    [bookId, borrower],
  );
  return result.rows[0] ? { borrower: result.rows[0].borrower, lentAt: result.rows[0].lent_at } : null;
}

async function giveBack(bookId) {
  const result = await pool.query('update loan set returned_at = now() where book_id = $1 and returned_at is null', [bookId]);
  return result.rowCount > 0;
}

async function shelfLoans(shelf) {
  const result = await pool.query(
    `select b.id, b.title, b.author, l.borrower, l.lent_at
       from loan l join book b on b.id = l.book_id
      where b.shelf = $1 and l.returned_at is null
      order by b.title`,
    [shelf],
  );
  return result.rows;
}

module.exports = { currentLoan, lend, giveBack, shelfLoans };

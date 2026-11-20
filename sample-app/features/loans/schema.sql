create table if not exists loan (
  id serial primary key,
  book_id integer not null references book (id) on delete cascade,
  borrower text not null,
  lent_at timestamptz not null default now(),
  returned_at timestamptz
);

create unique index if not exists loan_current on loan (book_id) where returned_at is null;

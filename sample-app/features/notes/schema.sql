create table if not exists note (
  id serial primary key,
  book_id integer not null references book (id) on delete cascade,
  text text not null,
  created_at timestamptz not null default now()
);

create index if not exists note_book on note (book_id, created_at desc);

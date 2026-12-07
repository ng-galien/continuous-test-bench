create table if not exists book_tag (
  book_id integer not null references book (id) on delete cascade,
  name text not null,
  created_at timestamptz not null default now()
);

create unique index if not exists book_tag_name on book_tag (book_id, lower(name));
create index if not exists book_tag_by_name on book_tag (lower(name));

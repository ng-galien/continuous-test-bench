create table if not exists book (
  id serial primary key,
  shelf text not null,
  title text not null,
  author text not null,
  created_at timestamptz not null default now()
);

create index if not exists book_shelf on book (shelf);

alter table book add column if not exists isbn text;

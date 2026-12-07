create table if not exists note (
  id serial primary key,
  carnet text not null,
  text text not null
);

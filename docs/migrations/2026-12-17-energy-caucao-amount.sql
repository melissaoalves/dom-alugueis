-- Acerto de saída: permite abater a energia/consumo em aberto do caução.
-- energy_caucao_amount = parte da energia do lançamento quitada com o caução.
-- Assim como caucao_amount (aluguel+água), NÃO conta como "Recebido": o caução
-- já foi receita no início do contrato. Evita contar a mesma entrada duas vezes.

alter table monthly_entries
  add column if not exists energy_caucao_amount numeric(12,2) not null default 0;

comment on column monthly_entries.energy_caucao_amount is
  'Valor da energia quitado com o caução (não conta como recebido). Espelha caucao_amount para a energia.';

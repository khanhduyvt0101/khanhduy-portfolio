# Cashbook server, local round trip

Started from `services/cashbook/server` on a random loopback port with a temporary SQLite file and a one-product fleet file: `/health` 200; through `createCashbook` (environment `production`) one guarded cost call and one revenue entry were sent and read back from the database (usage row 12300 micro-USD, revenue row 1900 USD minor units, replay of the same order id stored once); unsigned write answered 401; the built dashboard's index page was served. Also started with no fleet file at all

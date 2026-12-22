CREATE TABLE gnclock(hostname, pid);
CREATE TABLE books(root_account_guid);
CREATE TABLE commodities(guid, namespace, mnemonic, fullname, fraction);
CREATE TABLE accounts(guid PRIMARY KEY, name, account_type, commodity_guid,
                      parent_guid, code, description, hidden, placeholder, commodity_scu DEFAULT 100, non_std_scu DEFAULT 0);
CREATE TABLE transactions(guid TEXT PRIMARY KEY, currency_guid, num, post_date,
                          enter_date, description);
CREATE TABLE splits(guid TEXT PRIMARY KEY, tx_guid, account_guid, memo, action,
                    reconcile_state, reconcile_date, value_num INTEGER, value_denom INTEGER,
                    quantity_num INTEGER, quantity_denom INTEGER, lot_guid);
CREATE TABLE slots(obj_guid, name, slot_type, string_val, int64_val, double_val,
                   numeric_val_num, numeric_val_denom, gdate_val);
CREATE TABLE prices(commodity_guid, date, value_num, value_denom);
INSERT INTO books VALUES ('root');
INSERT INTO commodities VALUES ('aud', 'CURRENCY', 'AUD', 'Test currency', 100);
INSERT INTO accounts (guid, name, account_type, commodity_guid, parent_guid) VALUES
    ('root', 'Root', 'ROOT', NULL, NULL),
    ('bank', 'Bank', 'BANK', 'aud', 'root'),
    ('saving', 'Savings', 'BANK', 'aud', 'root'),
    ('expense', 'Expense', 'EXPENSE', 'aud', 'root'),
    ('owed', 'Receivable', 'ASSET', 'aud', 'root');

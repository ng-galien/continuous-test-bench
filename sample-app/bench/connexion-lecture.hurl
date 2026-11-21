# Ouvrir une session
POST http://127.0.0.1:4460/api/reading/session
{"password": "{{reading_password}}"}
HTTP 201
[Captures]
account_token: jsonpath "$.token"

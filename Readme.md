# TaskForge

The local port for Redis is 6379 but there is a local redis is running on so I have to use the port 6380
The local port for Postgress is 5432 but there is local postgres is running on so I have to use the port 5433

# Command i have used in between

Commands that found the root cause
Command What it tells you
docker compose ps -a Which containers are running, healthy, and which host ports they publish
docker compose port postgres 5432 The host address Docker mapped to that container port (this exposed 5433)
docker compose exec postgres pg_isready -U taskforge Whether Postgres is accepting connections from inside the container
netstat -ano | findstr :PORT Which processes (and PIDs) are listening on a port
tasklist /FI "PID eq <pid>" Which program owns a PID
Test-NetConnection 127.0.0.1 -Port N Whether a TCP connection to that host and port succeeds (TcpTestSucceeded)
curl.exe -i --max-time 5 <url> The status and headers of a response, and a timeout if the server hangs
taskkill /PID <pid> /F Stops a stale process

# Built from the repo's root (see compose.yaml), because the learner uses the app's live.js.
FROM node:22-bookworm-slim AS node

FROM python:3.13-slim-bookworm
# Node needs these two; the slim Python image may not have them.
RUN apt-get update && apt-get install -y --no-install-recommends libstdc++6 libatomic1 && rm -rf /var/lib/apt/lists/*
COPY --from=node /usr/local/bin/node /usr/local/bin/node
WORKDIR /app/recorder
COPY live.js /app/live.js
COPY recorder/common.py recorder/recorder.py recorder/learner.py recorder/learn.mjs ./
ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 CONFIG=/config/config.toml
# Fail now rather than one night: Node must run here, and both need UK time.
RUN node -e "if (new Intl.DateTimeFormat('en-GB',{hour:'2-digit',timeZone:'Europe/London'}).format(new Date('2026-07-01T12:00Z')) !== '13') process.exit(1)" \
 && python -c "import recorder, learner"
USER 1000:1000
HEALTHCHECK --interval=5m --timeout=10s --start-period=2m CMD ["python", "recorder.py", "health"]
CMD ["python", "recorder.py", "run"]

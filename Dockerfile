FROM python:3.12-slim
WORKDIR /app
COPY server.py README.md ./
COPY web ./web
COPY assets ./assets
EXPOSE 8765
CMD ["python", "server.py"]

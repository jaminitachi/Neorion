FROM python:3.11-slim
WORKDIR /app
COPY . /app
RUN pip install --no-cache-dir fastapi uvicorn
CMD ["uvicorn", "pkg.app:app", "--host", "0.0.0.0"]

FROM python:3.11-slim
WORKDIR /srv
COPY . .
RUN pip install "fastapi==0.79.1" uvicorn
ENV ADMIN_PREFIX=/ops
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0"]

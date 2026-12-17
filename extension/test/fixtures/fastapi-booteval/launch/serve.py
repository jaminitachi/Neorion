import uvicorn

MODULE = "app.main"
TARGET = MODULE + ":app"

if __name__ == "__main__":
    uvicorn.run(TARGET, host="0.0.0.0", port=8000)

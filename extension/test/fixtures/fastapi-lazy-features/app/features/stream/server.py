from fastapi import FastAPI

app = FastAPI()


@app.get("/events")
async def events():
    return []

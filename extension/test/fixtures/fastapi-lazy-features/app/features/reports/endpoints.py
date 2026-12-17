from fastapi import APIRouter

router = APIRouter()


@router.get("/reports/summary")
async def lazy_summary():
    return {}


@router.get("/reports/{report_id}")
async def get_report(report_id: str):
    return {"id": report_id}


@router.get("/{section}/here")
async def section_here(section: str):
    return {}

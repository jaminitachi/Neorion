from fastapi import APIRouter

router = APIRouter()


@router.get("/reports/pinned")
async def lazy_pinned_report():
    return {}


@router.get("/reports/archive")
async def lazy_archived_reports():
    return []


@router.get("/reports/{report_id}")
async def get_report(report_id: str):
    return {"id": report_id}


@router.get("/{section}/here")
async def section_here(section: str):
    return {}

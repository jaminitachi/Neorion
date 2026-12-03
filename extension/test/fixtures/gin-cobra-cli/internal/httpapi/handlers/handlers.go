package handlers

import (
	"net/http"

	"example.com/fleetctl/internal/store"
	"github.com/gin-gonic/gin"
)

type Handler struct {
	store *store.Store
}

func New(st *store.Store) *Handler {
	return &Handler{store: st}
}

func (h *Handler) Health(c *gin.Context) { c.String(http.StatusOK, "ok") }

func (h *Handler) ListItems(c *gin.Context) { c.JSON(http.StatusOK, h.store.Items()) }

func (h *Handler) ListItemsV2(c *gin.Context) { c.JSON(http.StatusOK, gin.H{"items": h.store.Items()}) }

func (h *Handler) CreateItem(c *gin.Context) { c.Status(http.StatusCreated) }

func (h *Handler) DeleteItem(c *gin.Context) { c.Status(http.StatusNoContent) }

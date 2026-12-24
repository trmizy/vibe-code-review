from django.db import models


class Product(models.Model):
    name = models.CharField(max_length=100)

    class Meta:
        db_table = "products"


class Category(models.Model):
    title = models.CharField(max_length=50)
